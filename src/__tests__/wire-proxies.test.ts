import assert from "node:assert";
import { describe, it } from "node:test";
import { wireIpcProxies } from "../client.js";

// Minimal stand-ins: wireIpcProxies only touches _registeredTools and ipc.call.
function fakeServer(names: string[]) {
  const _registeredTools: Record<string, { handler?: unknown }> = {};
  for (const n of names) _registeredTools[n] = {};
  return { _registeredTools } as never;
}

function handlerOf(server: unknown, name: string): (a: Record<string, unknown>) => Promise<unknown> {
  const tools = (
    server as { _registeredTools: Record<string, { handler: (a: Record<string, unknown>) => Promise<unknown> }> }
  )._registeredTools;
  return tools[name].handler;
}

describe("wireIpcProxies", () => {
  it("defaults to ipc.call when no call fn is given", async () => {
    const seen: Array<[string, unknown]> = [];
    const ipc = {
      call: async (t: string, a: Record<string, unknown>) => {
        seen.push([t, a]);
        return "ok";
      },
    };
    const server = fakeServer(["telegram-send-file"]);
    wireIpcProxies(server, ipc as never);
    assert.strictEqual(await handlerOf(server, "telegram-send-file")({ chatId: "me" }), "ok");
    assert.deepStrictEqual(seen, [["telegram-send-file", { chatId: "me" }]]);
  });

  it("routes through an injected call fn instead of ipc.call", async () => {
    const ipc = {
      call: async () => {
        throw new Error("ipc.call must not be used");
      },
    };
    const server = fakeServer(["telegram-download-media"]);
    wireIpcProxies(server, ipc as never, async (tool, args) => ({ tool, args }));
    assert.deepStrictEqual(await handlerOf(server, "telegram-download-media")({ messageId: 7 }), {
      tool: "telegram-download-media",
      args: { messageId: 7 },
    });
  });
});
