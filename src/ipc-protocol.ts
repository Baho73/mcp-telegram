// FILE: src/ipc-protocol.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Define and (de)serialize the newline-delimited JSON IPC messages exchanged between client and owner (master/serve).
//   SCOPE: Message type union (tool/login), encode to a framed line, parse framed lines from a buffer with malformed-line tolerance.
//   DEPENDS: none
//   LINKS: M-IPC-PROTO
//   ROLE: RUNTIME
//   MAP_MODE: EXPORTS
// END_MODULE_CONTRACT
//
// START_MODULE_MAP
//   encodeMessage - serialize an IpcMessage to a newline-framed JSON line
//   parseMessages - parse framed lines from a buffer, returning messages + leftover remainder
//   IpcMessage - union of tool/tool_response/login_start/login_qr/login_done shapes
//   IpcToolRequest - client->owner: invoke an MCP tool
//   IpcToolResponse - owner->client: tool result or error
//   IpcLoginStart - client->owner: begin QR login flow
//   IpcLoginQr - owner->client: QR code URL frame
//   IpcLoginDone - owner->client: QR login finished
//   McpRegisteredTool - shape of an SDK registered tool (handler field)
//   McpServerInternal - typed view of the SDK's _registeredTools registry
// END_MODULE_MAP
//
// START_CHANGE_SUMMARY
//   LAST_CHANGE: v1.0.0 - GRACE markup added (Phase 1 graph adoption); no behaviour change.
// END_CHANGE_SUMMARY

/** MCP SDK internal tool registry — field name "handler" confirmed in SDK v1.29.0 */
export type McpRegisteredTool = {
  handler: (args: Record<string, unknown>, extra: Record<string, unknown>) => Promise<unknown>;
};
export interface McpServerInternal {
  _registeredTools: Record<string, McpRegisteredTool>;
}

/** Client → Master: invoke MCP tool */
export interface IpcToolRequest {
  type: "tool";
  id: string;
  tool: string;
  args: Record<string, unknown>;
}

/** Master → Client: tool result */
export interface IpcToolResponse {
  type: "tool_response";
  id: string;
  result?: unknown;
  error?: string;
}

/** Client → Master: begin QR login flow */
export interface IpcLoginStart {
  type: "login_start";
  id: string;
}

/** Master → Client: QR code URL to display (may fire multiple times as URL refreshes) */
export interface IpcLoginQr {
  type: "login_qr";
  id: string;
  url: string;
}

/** Master → Client: QR login finished */
export interface IpcLoginDone {
  type: "login_done";
  id: string;
  success: boolean;
  username?: string;
  error?: string;
}

export type IpcMessage = IpcToolRequest | IpcToolResponse | IpcLoginStart | IpcLoginQr | IpcLoginDone;

/** Encode a message as newline-delimited JSON */
export function encodeMessage(msg: IpcMessage): string {
  return `${JSON.stringify(msg)}\n`;
}

/** Parse newline-delimited JSON messages from a buffer, returns parsed messages + leftover */
export function parseMessages(buf: string): { messages: IpcMessage[]; remaining: string } {
  const lines = buf.split("\n");
  const remaining = lines.pop() ?? "";
  const messages: IpcMessage[] = [];
  // START_BLOCK_PARSE_MESSAGES
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Partial<IpcMessage>;
      if (isIpcMessage(parsed)) messages.push(parsed);
    } catch {
      // Skip malformed lines
    }
  }
  // END_BLOCK_PARSE_MESSAGES
  return { messages, remaining };
}

function isIpcMessage(m: Partial<IpcMessage>): m is IpcMessage {
  if (!m || typeof m !== "object" || typeof m.type !== "string" || typeof m.id !== "string") return false;
  return (
    m.type === "tool" ||
    m.type === "tool_response" ||
    m.type === "login_start" ||
    m.type === "login_qr" ||
    m.type === "login_done"
  );
}
