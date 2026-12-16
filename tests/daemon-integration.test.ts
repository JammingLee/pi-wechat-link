import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { DEFAULT_CONFIG, getPaths, saveConfig } from "../src/config.js";
import { WechatDaemon } from "../src/daemon/daemon.js";
import { ipcRequest } from "../src/daemon/ipc.js";
import { saveAccount } from "../src/ilink/account.js";
import { Store } from "../src/store/database.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

async function waitFor(check: () => boolean, timeoutMs = 8_000): Promise<void> {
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
    const server: Server = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        const url = request.url || "";
        if (url.includes("getupdates")) {
          polls++;
          if (polls === 1) {
            response.writeHead(200, { "Content-Type": "application/json" });
            response.end(JSON.stringify({
              ret: 0,
              get_updates_buf: "cursor-1",
              msgs: [{
                message_id: "100",
                from_user_id: "owner@im.wechat",
                context_token: "context-1",
                item_list: [{ type: 1, text_item: { text: "hello" } }],
              }],
            }));
          } else {
            setTimeout(() => {
              response.writeHead(200, { "Content-Type": "application/json" });
              response.end(JSON.stringify({ ret: 0, get_updates_buf: "cursor-1", msgs: [] }));
            }, 100);
          }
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
    process.env.PI_WECHAT_HOME = dir;
    process.env.PI_WECHAT_WORKSPACE = dir;
    process.env.PI_CLI_PATH = wrapper;
    cleanup.push(() => {
      process.env = oldEnv;
    });
    const paths = getPaths();
    saveConfig(paths.configFile, { ...DEFAULT_CONFIG, accountId: "account", baseUrl, dmPolicy: "owner" });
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
    await waitFor(() => sent.includes("echo:hello"));
    assert.ok(sent.includes("✅ Pi 微信桥接已重新连接。"));
    const status = (await ipcRequest(paths.socketFile, { type: "status" })) as { queue: { sessions: number; pending: number } };
    assert.equal(status.queue.sessions, 1);
    assert.equal(status.queue.pending, 0);
    await daemon.stop();
  });
});
