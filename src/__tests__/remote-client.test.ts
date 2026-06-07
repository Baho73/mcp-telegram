import assert from "node:assert";
import { describe, it } from "node:test";
import { resolveRemoteConfig } from "../remote-client.js";

// runRemoteClient's call/reconnect/serve behaviour is verified at the composition layer:
//   - sshPipeTransport spawn/forward/reap      → ipc-transport.test.ts (V-M-IPC-TRANSPORT)
//   - never-exit lazy reconnect over a transport → ipc-client.test.ts   (V-M-CLIENT)
// This file covers the module's own logic: config resolution and the missing-ssh error path.

describe("resolveRemoteConfig", () => {
  it("parses ssh args and defaults socket + bridge", () => {
    const cfg = resolveRemoteConfig({ MCP_TELEGRAM_SSH: "-o ConnectTimeout=15 root@host" } as NodeJS.ProcessEnv);
    assert.deepStrictEqual(cfg.sshArgs, ["-o", "ConnectTimeout=15", "root@host"]);
    assert.strictEqual(cfg.socket, "/root/.mcp-telegram/daemon.sock");
    assert.strictEqual(cfg.bridgeCommand, "nc -U /root/.mcp-telegram/daemon.sock");
  });

  it("honours a custom socket in the default bridge", () => {
    const cfg = resolveRemoteConfig({
      MCP_TELEGRAM_SSH: "root@host",
      MCP_TELEGRAM_REMOTE_SOCKET: "/root/.mcp-telegram-ivan2/daemon.sock",
    } as NodeJS.ProcessEnv);
    assert.strictEqual(cfg.bridgeCommand, "nc -U /root/.mcp-telegram-ivan2/daemon.sock");
  });

  it("honours an explicit bridge command (e.g. socat)", () => {
    const cfg = resolveRemoteConfig({
      MCP_TELEGRAM_SSH: "root@host",
      MCP_TELEGRAM_REMOTE_BRIDGE: "socat - UNIX-CONNECT:/x.sock",
    } as NodeJS.ProcessEnv);
    assert.strictEqual(cfg.bridgeCommand, "socat - UNIX-CONNECT:/x.sock");
  });

  it("collapses extra whitespace in ssh args", () => {
    const cfg = resolveRemoteConfig({ MCP_TELEGRAM_SSH: "  -p 22   root@host  " } as NodeJS.ProcessEnv);
    assert.deepStrictEqual(cfg.sshArgs, ["-p", "22", "root@host"]);
  });

  it("throws SSH_PIPE_UNAVAILABLE when MCP_TELEGRAM_SSH is missing", () => {
    assert.throws(() => resolveRemoteConfig({} as NodeJS.ProcessEnv), /SSH_PIPE_UNAVAILABLE/);
  });

  it("throws when MCP_TELEGRAM_SSH is blank", () => {
    assert.throws(() => resolveRemoteConfig({ MCP_TELEGRAM_SSH: "   " } as NodeJS.ProcessEnv), /SSH_PIPE_UNAVAILABLE/);
  });
});
