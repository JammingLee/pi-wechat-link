#!/usr/bin/env node
import { createInterface } from "node:readline";

let sessionFile = process.env.FAKE_PI_INITIAL_SESSION || "/tmp/fake-pi-initial.jsonl";
let lastAssistantText = "";
let promptCount = 0;
let promptAborted = false;
const rl = createInterface({ input: process.stdin });

function send(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const command = JSON.parse(line);
  const id = command.id;
  switch (command.type) {
    case "get_state":
      send({ id, type: "response", command: command.type, success: true, data: {
        sessionFile,
        model: { provider: "fake", id: "model-1", input: process.env.FAKE_PI_TEXT_ONLY === "1" ? ["text"] : ["text", "image"] },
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
    case "get_available_models":
      send({ id, type: "response", command: command.type, success: true, data: [
        { provider: "fake", id: "model-1", contextWindow: 128000, reasoning: false },
        { provider: "fake", id: "model-2", contextWindow: 128000, reasoning: true },
      ] });
      break;
    case "set_model":
      send({ id, type: "response", command: command.type, success: true, data: { provider: command.provider, id: command.modelId } });
      break;
    case "get_available_thinking_levels":
      send({ id, type: "response", command: command.type, success: true, data: ["off", "low", "medium", "high"] });
      break;
    case "set_thinking_level":
      send({ id, type: "response", command: command.type, success: true });
      break;
    case "get_session_stats":
      send({ id, type: "response", command: command.type, success: true, data: {
        sessionFile,
        sessionId: "fake-session",
        userMessages: 1,
        assistantMessages: 1,
        toolCalls: 0,
        totalMessages: 2,
        tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
        cost: 0.001,
        contextUsage: { tokens: 15, contextWindow: 128000, percent: 0.01 },
      } });
      break;
    case "get_commands":
      send({ id, type: "response", command: command.type, success: true, data: [
        { name: "demo", description: "Demo extension command", source: "extension" },
        { name: "template", description: "Demo prompt template", source: "prompt" },
        { name: "skill:demo", description: "Demo skill", source: "skill" },
      ] });
      break;
    case "prompt": {
      promptCount++;
      promptAborted = false;
      const delayMs = Number(process.env.FAKE_PI_PROMPT_DELAY_MS || 0);
      if (promptCount === 1 && process.env.FAKE_PI_REJECT_FIRST_PROMPT === "1") {
        send({ id, type: "response", command: command.type, success: false, error: "fake prompt failure" });
        return;
      }
      const imageSummary = Array.isArray(command.images) && command.images.length
        ? ` [images:${command.images.length}:${command.images.map((image) => image.mimeType).join(",")}]`
        : "";
      const text = `echo:${command.message}${imageSummary}`;
      lastAssistantText = text;
      send({ id, type: "response", command: command.type, success: true, data: { disposition: "started" } });
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (promptAborted) {
        send({ type: "agent_settled", aborted: true });
        return;
      }
      send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } });
      send({ type: "agent_settled", aborted: false });
      break;
    }
    case "get_last_assistant_text":
      send({ id, type: "response", command: command.type, success: true, data: lastAssistantText || null });
      break;
    case "abort":
      promptAborted = true;
      send({ id, type: "response", command: command.type, success: true });
      send({ type: "agent_settled", aborted: true });
      break;
    default:
      send({ id, type: "response", command: command.type, success: false, error: `unsupported ${command.type}` });
  }
});
