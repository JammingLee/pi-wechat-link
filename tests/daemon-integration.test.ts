import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { createCipheriv } from "node:crypto";
import { readSessionLease, startHandoffWatcher } from "pi-bridge-core";
import { DEFAULT_CONFIG, getPaths, saveConfig } from "../src/config.js";
import { WechatDaemon } from "../src/daemon/daemon.js";
import { ipcRequest } from "../src/daemon/ipc.js";
import { saveAccount } from "../src/ilink/account.js";
import { Store } from "../src/store/database.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

async function waitFor(check: () => boolean, timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("daemon integration", () => {
  it("receives a WeChat message, runs Pi, and sends the reply", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-wechat-daemon-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const fixture = resolve("tests/fixtures/fake-pi.mjs");
    const wrapper = join(dir, "fake-pi");
    writeFileSync(wrapper, `#!/bin/sh\nexec ${process.execPath} ${fixture} "$@"\n`);
    chmodSync(wrapper, 0o755);

    let polls = 0;
    const sent: string[] = [];
    const messages = [
      "hello",
      "/name 测试会话",
      "/model",
      "/thinking high",
      "/status",
      "/usage",
      "/prompts",
      "/skills",
      "/resume",
      "/resume 1",
      "/new",
      "/template hi",
      "/unknown",
      "",
      "",
    ];
    const server: Server = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        const url = request.url || "";
        if (request.method === "GET" && url.includes("/c2c/download")) {
          const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jNioAAAAASUVORK5CYII=", "base64");
          const encrypted = createCipheriv("aes-128-ecb", Buffer.alloc(16, 7), null);
          response.writeHead(200, { "Content-Type": "application/octet-stream" });
          response.end(Buffer.concat([encrypted.update(png), encrypted.final()]));
          return;
        }
        if (url.includes("getupdates")) {
          polls++;
          const index = polls - 1;
          const text = messages[index];
          response.writeHead(200, { "Content-Type": "application/json" });
          response.end(JSON.stringify({
            ret: 0,
            get_updates_buf: `cursor-${polls}`,
            msgs: text === undefined ? [] : [{
              message_id: String(100 + index),
              from_user_id: "owner@im.wechat",
              context_token: `context-${index + 1}`,
              item_list: index === 14
                ? [{ type: 2, image_item: {} }]
                : index === 13
                ? [{ type: 2, image_item: { aeskey: Buffer.alloc(16, 7).toString("hex"), media: { full_url: `${baseUrl}/c2c/download?encrypted_query_param=fixture` } } }]
                : [{ type: 1, text_item: { text } }],
            }],
          }));
          return;
        }
        if (url.includes("getconfig")) {
          response.writeHead(200, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ ret: 0, typing_ticket: "ticket" }));
          return;
        }
        if (url.includes("sendmessage")) {
          const parsed = JSON.parse(body);
          sent.push(parsed.msg.item_list[0].text_item.text);
          response.writeHead(200, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ ret: 0, message_id: "200" }));
          return;
        }
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ ret: 0 }));
      });
    });
    cleanup.push(() => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("mock server did not bind");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const oldEnv = { ...process.env };
    const agentDir = join(dir, "agent");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PI_WECHAT_HOME = join(agentDir, "wechat");
    process.env.PI_WECHAT_WORKSPACE = dir;
    process.env.PI_CODING_AGENT_SESSION_DIR = join(agentDir, "sessions");
    process.env.PI_CLI_PATH = wrapper;
    cleanup.push(() => {
      process.env = oldEnv;
    });
    const paths = getPaths();
    mkdirSync(paths.sessionDir, { recursive: true });
    const historyPath = join(paths.sessionDir, "history.jsonl");
    writeFileSync(historyPath, `${JSON.stringify({ type: "session", version: 3, id: "history-id", timestamp: new Date().toISOString(), cwd: dir })}\n${JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: "历史消息", timestamp: Date.now() } })}\n`);
    const qqDir = join(agentDir, "qq");
    mkdirSync(qqDir, { recursive: true });
    writeFileSync(join(qqDir, "state.json"), JSON.stringify({ sessions: { qq: historyPath } }));
    writeFileSync(join(qqDir, "gateway.json"), JSON.stringify({ owner: { status: "connected", heartbeatAt: new Date().toISOString() } }));
    let handoffs = 0;
    const stopHandoff = startHandoffWatcher(() => { handoffs++; }, 20);
    cleanup.push(stopHandoff);
    saveConfig(paths.configFile, { ...DEFAULT_CONFIG, accountId: "account", baseUrl, cdnBaseUrl: `${baseUrl}/c2c`, dmPolicy: "owner", mergeImageWaitMs: 120, mergeTextWaitMs: 60, mergeMaxBatchMs: 500 });
    saveAccount(paths.accountFile, {
      accountId: "account",
      token: "token",
      baseUrl,
      userId: "owner@im.wechat",
      savedAt: new Date().toISOString(),
    });
    const seed = new Store(paths.databaseFile);
    seed.setContextToken("account", "owner@im.wechat", "context-0");
    seed.close();

    const daemon = new WechatDaemon();
    await daemon.start();
    cleanup.push(() => daemon.stop());
    await waitFor(() => sent.includes("未知命令。发送 /commands 查看支持的命令，或 /prompts 查看 Pi 模板。") && sent.some((text) => text.includes("[images:1:image/png]")) && sent.includes("图片暂时无法读取，请尝试重新发送。"));
    assert.ok(sent.includes("✅ Pi 微信桥接已重新连接。"));
    assert.ok(sent.includes("echo:hello"));
    assert.ok(sent.includes("会话已命名为：测试会话"));
    assert.ok(sent.some((text) => text.includes("可用模型") && text.includes("fake/model-1")));
    assert.ok(sent.includes("已切换思考强度：high"));
    assert.ok(sent.some((text) => text.includes("工作区：")));
    assert.ok(sent.some((text) => text.includes("输入 Token：10")));
    assert.ok(sent.some((text) => text.includes("/template")));
    assert.ok(sent.some((text) => text.includes("/skill:demo")));
    assert.ok(sent.some((text) => text.includes("最近会话")));
    assert.ok(sent.some((text) => text.includes("已新建当前微信会话")));
    assert.ok(sent.includes("echo:/template hi"));
    assert.ok(sent.includes("echo:请描述这张图片。 [images:1:image/png]"));
    assert.ok(sent.includes("图片暂时无法读取，请尝试重新发送。"));
    assert.ok(handoffs >= 1);
    assert.equal(readSessionLease(historyPath), undefined);
    const status = (await ipcRequest(paths.socketFile, { type: "status" })) as { queue: { sessions: number; pending: number }; metrics: { messagesProcessed: number; avgProcessingMs: number; messagesPerMinute: number } };
    assert.equal(status.queue.sessions, 1);
    assert.equal(status.queue.pending, 0);
    assert.ok(status.metrics.messagesProcessed > 0);
    assert.ok(status.metrics.avgProcessingMs >= 0);
    assert.ok(status.metrics.messagesPerMinute >= 0);
    await daemon.stop();
  });
});
