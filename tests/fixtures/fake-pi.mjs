#!/usr/bin/env node
import { createInterface } from "node:readline";

let sessionFile = process.env.FAKE_PI_INITIAL_SESSION || "/tmp/fake-pi-initial.jsonl";
let lastAssistantText = "";
const rl = createInterface({ input: process.stdin });

function send(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  const command = JSON.parse(line);
  const id = command.id;
  switch (command.type) {
    case "get_state":
      send({ id, type: "response", command: command.type, success: true, data: {
        sessionFile,
        sessionId: "fake-session",
        isStreaming: false,
        isCompacting: false,
        messageCount: 0,
        pendingMessageCount: 0,
        steeringMode: "one-at-a-time",
        followUpMode: "one-at-a-time",
        autoCompactionEnabled: true,
        inheritedSessionFile: process.env.PI_SESSION_FILE || null,
        inheritedSessionId: process.env.PI_SESSION_ID || null,
        inheritedSessionName: process.env.PI_SESSION_NAME || null,
      } });
      break;
    case "new_session":
      sessionFile = `${process.env.FAKE_PI_SESSION_DIR || "/tmp"}/fake-${Date.now()}.jsonl`;
      send({ id, type: "response", command: command.type, success: true, data: { cancelled: false } });
      break;
    case "switch_session":
      sessionFile = command.sessionPath;
      send({ id, type: "response", command: command.type, success: true, data: { cancelled: false } });
      break;
    case "set_session_name":
      send({ id, type: "response", command: command.type, success: true });
      break;
    case "prompt": {
      const text = `echo:${command.message}`;
      lastAssistantText = text;
      send({ id, type: "response", command: command.type, success: true, data: { disposition: "started" } });
      send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } });
      send({ type: "agent_settled", aborted: false });
      break;
    }
    case "get_last_assistant_text":
      send({ id, type: "response", command: command.type, success: true, data: lastAssistantText || null });
      break;
    case "abort":
      send({ id, type: "response", command: command.type, success: true });
      break;
    default:
      send({ id, type: "response", command: command.type, success: false, error: `unsupported ${command.type}` });
  }
});
