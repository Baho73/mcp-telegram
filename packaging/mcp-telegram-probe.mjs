// Tiny IPC probe used by the watchdog: connect to a daemon socket, call telegram-status,
// print the status text (or an error marker). Exit 0 always; the caller greps the output.
import { connect } from "node:net";

const sock = process.argv[2];
if (!sock) {
  console.log("NO_SOCKET");
  process.exit(0);
}

const s = connect(sock);
let buf = "";
let done = false;
const fin = (text) => {
  if (done) return;
  done = true;
  console.log(text);
  try {
    s.destroy();
  } catch {}
  process.exit(0);
};

s.on("connect", () => s.write(`${JSON.stringify({ type: "tool", id: "wd", tool: "telegram-status", args: {} })}\n`));
s.on("data", (d) => {
  buf += d.toString("utf-8");
  if (buf.includes("\n")) {
    try {
      const j = JSON.parse(buf.trim().split("\n")[0]);
      const t = j?.result?.content?.[0]?.text ?? j?.error ?? "NO_TEXT";
      fin(t);
    } catch {
      fin("PARSE_ERR");
    }
  }
});
s.on("error", (e) => fin(`ERR ${e.message}`));
setTimeout(() => fin("TIMEOUT"), 6000);
