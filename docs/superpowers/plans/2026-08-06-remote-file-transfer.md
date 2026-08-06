# M-REMOTE-FILES Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Файловые аргументы тулз в remote-режиме трактуются как пути на локальной машине; байты ездят на VPS и обратно по уже открытому ssh, прозрачно для любого MCP-клиента.

**Architecture:** Обёртка над функцией вызова тулзы внутри локального `runRemoteClient`. Направление перекачки определяется именем аргумента (`filePath`/`photoPath` → вверх, `downloadPath`/`savePath` → вниз). Перекачка — отдельный `ssh <args> "cat …"` процесс, независимый от IPC-канала. Сервер и пользователи OpenClaw не затрагиваются.

**Tech Stack:** TypeScript (ESM, NodeNext), `node:child_process`, `node:fs`, тесты — `node:test` + `node:assert` через `tsx --test`, линт — biome.

Спека: `docs/superpowers/specs/2026-08-06-remote-file-transfer-design.md`

## Global Constraints

- Ветка: `feature/shared-telegram-daemon`. Работать в ней, не создавать новую.
- Новых npm-зависимостей не добавлять. Только stdlib Node.
- Каждый новый/изменённый файл несёт GRACE-разметку: `MODULE_CONTRACT`, `MODULE_MAP`, `CHANGE_SUMMARY`, блоки `START_BLOCK_*`/`END_BLOCK_*`.
- Формат лог-маркеров: `[remote-files][<function>][BLOCK_NAME]`, вывод только в `console.error` (stdout занят MCP-протоколом).
- Тесты: `node:test` + `node:assert`, файлы в `src/__tests__/*.test.ts`, запуск `npx tsx --test src/__tests__/<file>.test.ts`.
- Не менять поведение `runClient` (локальный master/IPC режим) — новый параметр строго необязательный.
- Комментарии в коде — на английском, как во всём репозитории.
- Перед каждым коммитом: `npm run typecheck` и `npm run lint` зелёные.

## File Structure

| Файл | Ответственность |
|---|---|
| `src/remote-files.ts` (создать) | Вся логика шлюза: правило направления, подмена аргументов, перекачка, замена пути в ответе, ssh-раннер |
| `src/client.ts` (изменить, строки 263-272) | `wireIpcProxies` получает необязательную функцию вызова вместо жёсткого `ipc.call` |
| `src/remote-client.ts` (изменить, строка 87) | Подключение шлюза в remote-режиме |
| `src/__tests__/remote-files.test.ts` (создать) | Юниты на чистую логику с фейковым раннером |
| `docs/knowledge-graph.xml`, `docs/verification-plan.xml` | Запись модуля M-REMOTE-FILES и V-M-REMOTE-FILES |

---

### Task 1: `wireIpcProxies` принимает функцию вызова

**Files:**
- Modify: `src/client.ts:263-272` (и `MODULE_MAP` / `CHANGE_SUMMARY` в шапке файла)
- Test: `src/__tests__/wire-proxies.test.ts` (создать)

**Interfaces:**
- Produces: `export type ToolCall = (tool: string, args: Record<string, unknown>) => Promise<unknown>;` и `wireIpcProxies(server: McpServer, ipc: IpcClient, call?: ToolCall): void`

- [ ] **Step 1: Написать падающий тест**

Создать `src/__tests__/wire-proxies.test.ts`:

```ts
import assert from "node:assert";
import { describe, it } from "node:test";
import { wireIpcProxies } from "../client.js";

// Minimal stand-ins: wireIpcProxies only touches _registeredTools and ipc.call.
function fakeServer(names: string[]) {
  const _registeredTools: Record<string, { handler?: unknown }> = {};
  for (const n of names) _registeredTools[n] = {};
  return { _registeredTools } as never;
}

describe("wireIpcProxies", () => {
  it("defaults to ipc.call when no call fn is given", async () => {
    const seen: Array<[string, unknown]> = [];
    const ipc = { call: async (t: string, a: Record<string, unknown>) => { seen.push([t, a]); return "ok"; } };
    const server = fakeServer(["telegram-send-file"]);
    wireIpcProxies(server, ipc as never);
    const tool = (server as unknown as { _registeredTools: Record<string, { handler: (a: unknown) => Promise<unknown> }> })
      ._registeredTools["telegram-send-file"];
    assert.strictEqual(await tool.handler({ chatId: "me" }), "ok");
    assert.deepStrictEqual(seen, [["telegram-send-file", { chatId: "me" }]]);
  });

  it("routes through an injected call fn instead of ipc.call", async () => {
    const ipc = { call: async () => { throw new Error("ipc.call must not be used"); } };
    const server = fakeServer(["telegram-download-media"]);
    wireIpcProxies(server, ipc as never, async (tool, args) => ({ tool, args }));
    const tool = (server as unknown as { _registeredTools: Record<string, { handler: (a: unknown) => Promise<unknown> }> })
      ._registeredTools["telegram-download-media"];
    assert.deepStrictEqual(await tool.handler({ messageId: 7 }), {
      tool: "telegram-download-media",
      args: { messageId: 7 },
    });
  });
});
```

- [ ] **Step 2: Убедиться, что тест падает**

Run: `npx tsx --test src/__tests__/wire-proxies.test.ts`
Expected: FAIL — второй тест бросает `ipc.call must not be used` (третий параметр игнорируется).

- [ ] **Step 3: Минимальная реализация**

В `src/client.ts` заменить блок `BLOCK_WIRE_PROXIES` (строки 263-272) на:

```ts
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
```

- [ ] **Step 4: Обновить GRACE-разметку в шапке `src/client.ts`**

В `MODULE_MAP` заменить строку про `wireIpcProxies` на:

```
//   ToolCall - signature of a tool invocation (tool name + args -> MCP result)
//   wireIpcProxies - replace each registered tool handler with a forwarding proxy (defaults to ipc.call; the remote client injects the file gateway)
```

В `CHANGE_SUMMARY` первой строкой (прежний `LAST_CHANGE` сдвинуть в `PRIOR`):

```
//   LAST_CHANGE: v1.3.0 - wireIpcProxies takes an optional ToolCall so the remote client can wrap calls with the file gateway (M-REMOTE-FILES); default path unchanged.
```

Поднять `// VERSION:` в шапке до `1.3.0`.

- [ ] **Step 5: Тесты зелёные**

Run: `npx tsx --test src/__tests__/wire-proxies.test.ts && npm run typecheck && npm run lint`
Expected: оба теста PASS, typecheck и lint без ошибок.

- [ ] **Step 6: Коммит**

```bash
git add src/client.ts src/__tests__/wire-proxies.test.ts
git commit -m "grace(M-CLIENT): wireIpcProxies accepts an optional ToolCall for call wrapping"
```

---

### Task 2: Логика файлового шлюза

**Files:**
- Create: `src/remote-files.ts`
- Test: `src/__tests__/remote-files.test.ts`

**Interfaces:**
- Consumes: `ToolCall` из Task 1 (`src/client.js`)
- Produces:
  - `shellQuote(s: string): string`
  - `safeBase(p: string): string`
  - `export type SshRunner = (remoteCommand: string, io?: { stdinPath?: string; stdoutPath?: string }) => Promise<void>`
  - `withFileGateway(call: ToolCall, opts: { run: SshRunner; newId?: () => string }): ToolCall`

- [ ] **Step 1: Написать падающие тесты**

Создать `src/__tests__/remote-files.test.ts`:

```ts
import assert from "node:assert";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { safeBase, shellQuote, withFileGateway } from "../remote-files.js";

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

    assert.strictEqual(calledWith?.filePath, "/tmp/mcp-tg-xfer/ID/note.ogg");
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

    assert.strictEqual(calledWith?.downloadPath, "/tmp/mcp-tg-xfer/ID/photo.jpg");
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
```

- [ ] **Step 2: Убедиться, что тесты падают**

Run: `npx tsx --test src/__tests__/remote-files.test.ts`
Expected: FAIL — `Cannot find module '../remote-files.js'`.

- [ ] **Step 3: Реализация**

Создать `src/remote-files.ts`:

```ts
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

import { randomUUID } from "node:crypto";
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
```

- [ ] **Step 4: Тесты зелёные**

Run: `npx tsx --test src/__tests__/remote-files.test.ts && npm run typecheck && npm run lint`
Expected: все тесты PASS.

- [ ] **Step 5: Коммит**

```bash
git add src/remote-files.ts src/__tests__/remote-files.test.ts
git commit -m "grace(M-REMOTE-FILES): file gateway logic — path direction by argument name, staged remote transfer"
```

---

### Task 3: ssh-раннер, подключение в remote-режиме, GRACE-артефакты

**Files:**
- Modify: `src/remote-files.ts` (добавить `sshRunner`)
- Modify: `src/remote-client.ts:87`
- Modify: `docs/knowledge-graph.xml`, `docs/verification-plan.xml`
- Test: `src/__tests__/remote-files.test.ts` (дописать блок про `sshRunner`)

**Interfaces:**
- Consumes: `SshRunner`, `withFileGateway` из Task 2; `RemoteConfig.sshArgs` из `src/remote-client.ts`
- Produces: `sshRunner(sshArgs: string[], spawnFn?: typeof spawn): SshRunner`

- [ ] **Step 1: Написать падающий тест на раннер**

Дописать в конец `src/__tests__/remote-files.test.ts` (импорты — в шапку файла, к остальным, иначе biome ругнётся на порядок; `sshRunner` добавить в существующий импорт из `../remote-files.js`):

```ts
// в шапку файла:
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
// ...и sshRunner в уже существующий import { safeBase, shellQuote, withFileGateway } from "../remote-files.js";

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
```

- [ ] **Step 2: Убедиться, что тест падает**

Run: `npx tsx --test src/__tests__/remote-files.test.ts`
Expected: FAIL — `sshRunner` не экспортируется.

- [ ] **Step 3: Реализовать `sshRunner`**

В `src/remote-files.ts` добавить импорты и функцию (после `safeBase`):

```ts
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
```

```ts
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
```

Дописать в `MODULE_MAP` шапки строку про `sshRunner` (она уже указана в Task 2 — проверить, что присутствует).

- [ ] **Step 4: Тесты зелёные**

Run: `npx tsx --test src/__tests__/remote-files.test.ts`
Expected: все PASS, включая три новых.

- [ ] **Step 5: Подключить шлюз в remote-режиме**

В `src/remote-client.ts` заменить строку 87:

```ts
  wireIpcProxies(server, ipc);
```

на:

```ts
  wireIpcProxies(
    server,
    ipc,
    withFileGateway((tool, args) => ipc.call(tool, args), { run: sshRunner(config.sshArgs) }),
  );
```

Добавить импорт:

```ts
import { sshRunner, withFileGateway } from "./remote-files.js";
```

Обновить шапку `src/remote-client.ts`: в `MODULE_CONTRACT` добавить `M-REMOTE-FILES` в `DEPENDS`, поднять `VERSION` до `1.1.0`, в `CHANGE_SUMMARY` первой строкой:

```
//   LAST_CHANGE: v1.1.0 - tool calls now go through the file gateway (M-REMOTE-FILES), so path arguments mean local paths.
```

- [ ] **Step 6: Записать модуль в граф**

В `docs/knowledge-graph.xml` после блока `</M-REMOTE-CLIENT>` (строка 134) вставить:

```xml
      <M-REMOTE-FILES NAME="RemoteFiles" TYPE="CORE_LOGIC" STATUS="implemented">
        <purpose>Transparent file gateway for remote mode: tool path arguments mean paths on the user's machine, bytes travel to and from the daemon host over the same ssh credentials.</purpose>
        <path>src/remote-files.ts</path>
        <depends>M-CLIENT</depends>
        <verification-ref>V-M-REMOTE-FILES</verification-ref>
        <annotations>
          <fn-withFileGateway PURPOSE="Wrap a ToolCall so filePath/photoPath upload and downloadPath/savePath download" />
          <fn-sshRunner PURPOSE="Run one remote command over ssh, streaming a local file in or out" />
          <fn-shellQuote PURPOSE="Single-quote a path for a remote sh command, escaping embedded quotes" />
          <fn-safeBase PURPOSE="Reduce any local path to a safe remote basename" />
        </annotations>
      </M-REMOTE-FILES>
```

В блоке `<M-REMOTE-CLIENT>` дописать `M-REMOTE-FILES` в `<depends>`.

- [ ] **Step 7: Записать верификацию**

В `docs/verification-plan.xml` после `</V-M-REMOTE-CLIENT>` (строка 230) вставить:

```xml
    <V-M-REMOTE-FILES MODULE="M-REMOTE-FILES" PRIORITY="high">
      <test-files><file>src/__tests__/remote-files.test.ts</file></test-files>
      <module-checks><check-1>tsx --test src/__tests__/remote-files.test.ts</check-1></module-checks>
      <scenarios>
        <scenario-1 kind="success">filePath/photoPath are staged onto the daemon before the call and the staging dir is removed afterwards; downloadPath/savePath are staged on the daemon, copied back, renamed into place, and the reply text carries the local path.</scenario-1>
        <scenario-2 kind="failure">A failed upload never reaches the tool. A failed copy-back keeps the remote file and surfaces FILE_TRANSFER_FAILED naming its path, so downloaded media is never lost.</scenario-2>
        <scenario-3 kind="security">Paths are single-quoted with `'` escaped and basenames reduced to [A-Za-z0-9._-] with leading dots stripped, so a crafted filename cannot break out of the remote command or escape the staging dir.</scenario-3>
        <scenario-4 kind="success">sshRunner forwards ssh args verbatim, flushes the local write stream before resolving (no truncated downloads), and rejects with ssh stderr on non-zero exit.</scenario-4>
      </scenarios>
      <required-log-markers><marker-1>[remote-files][withFileGateway][BLOCK_FILE_GATEWAY]</marker-1></required-log-markers>
      <required-trace-assertions><assertion-1>Tools without file fields make no ssh calls at all.</assertion-1><assertion-2>runClient (local master/IPC mode) is unaffected — wireIpcProxies without a ToolCall keeps forwarding to ipc.call.</assertion-2></required-trace-assertions>
      <phase-follow-up>Live smoke on the laptop: download a photo into D:\tmp and send the same file back.</phase-follow-up>
    </V-M-REMOTE-FILES>
```

- [ ] **Step 8: Весь набор тестов и сборка**

Run: `npm test && npm run typecheck && npm run lint && npm run build`
Expected: всё зелёное, `dist/` собран.

- [ ] **Step 9: Живой смоук**

Перезапустить MCP-сервер telegram в Claude Code (`/mcp` → reconnect), затем:

1. `telegram-download-media` с `downloadPath: "D:\\tmp\\smoke.jpg"` на сообщении с фото — проверить, что файл существует локально и в ответе стоит `D:\tmp\smoke.jpg`, а не `/tmp/...`.
2. `telegram-send-file` с `filePath: "D:\\tmp\\smoke.jpg"` в «Избранное» — проверить, что файл дошёл.
3. На VPS: `ssh root@5.42.117.167 'ls /tmp/mcp-tg-xfer'` — должно быть пусто (staging чистится).

Записать результат в чат. Если п.1 или п.2 упал — чинить до зелёного, шаг не пропускать.

- [ ] **Step 10: Коммит**

```bash
git add src/remote-files.ts src/remote-client.ts src/__tests__/remote-files.test.ts docs/knowledge-graph.xml docs/verification-plan.xml
git commit -m "grace(M-REMOTE-FILES): ssh runner + remote-mode cutover, graph and verification entries"
```

---

## Self-Review

- **Покрытие спеки:** правило по имени поля — Task 2 Step 3; up/down механика — Task 2; экранирование и basename — Task 2 (тесты Step 1); сохранение файла при сбое down — Task 2 (тест «keeps the remote file»); замена пути в ответе — Task 2; переиспользование `resolveRemoteConfig`/`sshArgs` — Task 3 Step 5; отсутствие лимита размера — потоковый `cat` в `sshRunner`; GRACE-разметка — Task 1 Step 4, Task 2 Step 3, Task 3 Steps 5-7; проверка — Task 2 Step 1, Task 3 Steps 1 и 9.
- **Плейсхолдеров нет:** каждый шаг содержит готовый код или точную команду.
- **Согласованность типов:** `ToolCall` объявлен в Task 1 и импортируется в Task 2; `SshRunner` объявлен в Task 2 и реализован в Task 3; `withFileGateway`/`sshRunner` вызываются в Task 3 Step 5 ровно с теми сигнатурами.
- **Известное ограничение:** `mkdir -p` локальной папки назначения делается в шлюзе; создание локальных директорий для up-полей не требуется, файл уже существует.
