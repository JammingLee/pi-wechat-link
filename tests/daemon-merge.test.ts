import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { createCipheriv } from "node:crypto";
import { DEFAULT_CONFIG, getPaths, saveConfig, type Paths } from "../src/config.js";
import { WechatDaemon } from "../src/daemon/daemon.js";
import { saveAccount } from "../src/ilink/account.js";
import { Store } from "../src/store/database.js";
import type { ILinkMessage, ILinkMessageItem, WechatConfig } from "../src/types.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const OWNER = "owner@im.wechat";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jNioAAAAASUVORK5CYII=", "base64");
const KEY = Buffer.alloc(16, 7);

function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function waitFor(check: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition timed out");
    await delay(50);
  }
}

interface Harness {
  paths: Paths;
  daemon: WechatDaemon;
  sent: string[];
  enqueueText: (text: string) => void;
  enqueueImage: () => void;
  echoes: () => string[];
}

async function createHarness(overrides: Partial<WechatConfig>): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "pi-wechat-merge-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = resolve("tests/fixtures/fake-pi.mjs");
  const wrapper = join(dir, "fake-pi");
  writeFileSync(wrapper, `#!/bin/sh\nexec ${process.execPath} ${fixture} "$@"\n`);
  chmodSync(wrapper, 0o755);

  const sent: string[] = [];
  const queue: ILinkMessage[] = [];
  const waiters: Array<() => void> = [];
  let messageSeq = 0;
  let cursorSeq = 0;

  const server: Server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const url = request.url || "";
      if (request.method === "GET" && url.includes("/c2c/download")) {
        const cipher = createCipheriv("aes-128-ecb", KEY, null);
        response.writeHead(200, { "Content-Type": "application/octet-stream" });
        response.end(Buffer.concat([cipher.update(png), cipher.final()]));
        return;
      }
      if (url.includes("getupdates")) {
        const reply = () => {
          const message = queue.shift();
          response.writeHead(200, { "Content-Type": "application/json" });
          response.end(JSON.stringify({
            ret: 0,
            get_updates_buf: `cursor-${++cursorSeq}`,
            msgs: message ? [message] : [],
          }));
        };
        if (queue.length) reply();
        else waiters.push(reply);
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
  cleanup.push(() => new Promise<void>((resolvePromise) => {
    server.closeAllConnections();
    server.close(() => resolvePromise());
  }));
  await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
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
  cleanup.push(() => { process.env = oldEnv; });
  const paths = getPaths();
  mkdirSync(paths.sessionDir, { recursive: true });

  saveConfig(paths.configFile, {
    ...DEFAULT_CONFIG,
    accountId: "account",
    baseUrl,
    cdnBaseUrl: `${baseUrl}/c2c`,
    dmPolicy: "owner",
    notifyOnStart: false,
    ...overrides,
  });
  saveAccount(paths.accountFile, {
    accountId: "account",
    token: "token",
    baseUrl,
    userId: OWNER,
    savedAt: new Date().toISOString(),
  });
  const seed = new Store(paths.databaseFile);
  seed.setContextToken("account", OWNER, "context-0");
  seed.close();

  const wake = () => {
    while (waiters.length && queue.length) waiters.shift()?.();
  };
  const enqueue = (itemList: ILinkMessageItem[]) => {
    const id = String(++messageSeq);
    queue.push({
      message_id: id,
      from_user_id: OWNER,
      context_token: `context-${id}`,
      item_list: itemList,
    });
    wake();
  };
  const enqueueText = (text: string) => enqueue([{ type: 1, text_item: { text } }]);
  const enqueueImage = () => enqueue([{
    type: 2,
    image_item: { aeskey: KEY.toString("hex"), media: { full_url: `${baseUrl}/c2c/download?encrypted_query_param=fixture-${messageSeq + 1}` } },
  }]);

  const daemon = new WechatDaemon();
  await daemon.start();
  cleanup.push(() => daemon.stop());
  await waitFor(() => queue.length === 0 && waiters.length > 0, 2_000).catch(() => undefined);
  return { paths, daemon, sent, enqueueText, enqueueImage, echoes: () => sent.filter((text) => text.startsWith("echo:")) };
}

describe("daemon continuous message merging", () => {
  it("merges an image with follow-up text within the image window", async () => {
    const h = await createHarness({ mergeImageWaitMs: 400, mergeTextWaitMs: 200, mergeMaxBatchMs: 1_200 });
    h.enqueueImage();
    await delay(100);
    h.enqueueText("这张图是什么？");
    await waitFor(() => h.sent.includes("echo:这张图是什么？ [images:1:image/png]"));
    assert.deepEqual(h.echoes(), ["echo:这张图是什么？ [images:1:image/png]"]);
    await waitFor(() => h.sent.some((text) => text.startsWith("图片已收到")));
    assert.equal(h.sent.filter((text) => text.startsWith("图片已收到")).length, 1);
  });

  it("collects consecutive images and restarts the image wait for each one", async () => {
    const h = await createHarness({ mergeImageWaitMs: 400, mergeTextWaitMs: 200, mergeMaxBatchMs: 1_200 });
    h.enqueueImage();
    await delay(250);
    h.enqueueImage();
    await delay(250);
    h.enqueueImage();
    await waitFor(() => h.sent.includes("echo:请描述这张图片。 [images:3:image/png,image/png,image/png]"));
    assert.deepEqual(h.echoes(), ["echo:请描述这张图片。 [images:3:image/png,image/png,image/png]"]);
    await waitFor(() => h.sent.some((text) => text.startsWith("图片已收到")));
    assert.equal(h.sent.filter((text) => text.startsWith("图片已收到")).length, 1);
  });

  it("caps a continuous image batch at the maximum batch window", async () => {
    const h = await createHarness({ mergeImageWaitMs: 800, mergeTextWaitMs: 200, mergeMaxBatchMs: 500 });
    h.enqueueImage();
    await delay(100);
    h.enqueueImage();
    await delay(100);
    h.enqueueImage();
    await delay(100);
    h.enqueueImage();
    await delay(300);
    h.enqueueImage();
    await waitFor(() => h.sent.includes("echo:请描述这张图片。 [images:4:image/png,image/png,image/png,image/png]"));
    await waitFor(() => h.sent.includes("echo:请描述这张图片。 [images:1:image/png]"));
    assert.equal(h.echoes().length, 2);
  });

  it("merges text followed by an image inside the short text window", async () => {
    const h = await createHarness({ mergeImageWaitMs: 400, mergeTextWaitMs: 200, mergeMaxBatchMs: 1_200 });
    h.enqueueText("看看这张图");
    await delay(80);
    h.enqueueImage();
    await waitFor(() => h.sent.includes("echo:看看这张图 [images:1:image/png]"));
    assert.deepEqual(h.echoes(), ["echo:看看这张图 [images:1:image/png]"]);
    assert.equal(h.sent.filter((text) => text.startsWith("图片已收到")).length, 0);
  });

  it("merges consecutive text messages sent inside the text window", async () => {
    const h = await createHarness({ mergeImageWaitMs: 400, mergeTextWaitMs: 200, mergeMaxBatchMs: 1_200 });
    h.enqueueText("第一段");
    await delay(80);
    h.enqueueText("第二段");
    await waitFor(() => h.sent.includes("echo:第一段\n第二段"));
    assert.deepEqual(h.echoes(), ["echo:第一段\n第二段"]);
  });

  it("treats messages after the window as follow-up prompts", async () => {
    const h = await createHarness({ mergeImageWaitMs: 400, mergeTextWaitMs: 150, mergeMaxBatchMs: 1_200 });
    h.enqueueText("第一条");
    await delay(320);
    h.enqueueText("第二条");
    await waitFor(() => h.sent.includes("echo:第一条") && h.sent.includes("echo:第二条"));
    assert.deepEqual(h.echoes(), ["echo:第一条", "echo:第二条"]);
  });

  it("keeps slash commands out of pending image batches", async () => {
    const h = await createHarness({ mergeImageWaitMs: 400, mergeTextWaitMs: 200, mergeMaxBatchMs: 1_200 });
    h.enqueueImage();
    await delay(80);
    h.enqueueText("/new");
    await waitFor(() => h.sent.includes("echo:请描述这张图片。 [images:1:image/png]"));
    await waitFor(() => h.sent.some((text) => text.includes("已新建当前微信会话对应的 Pi 会话")));
    assert.equal(h.echoes().length, 1);
    assert.ok(h.echoes().every((text) => !text.includes("/new")));
  });

  it("sends one progress notice when a Pi prompt runs beyond its configured threshold", async () => {
    process.env.FAKE_PI_PROMPT_DELAY_MS = "250";
    const h = await createHarness({ promptProgressAfterMs: 80, promptTimeoutMs: 2_000 });
    h.enqueueText("长任务");
    await waitFor(() => h.sent.includes("任务仍在处理中，完成后会自动回复。"));
    await waitFor(() => h.sent.includes("echo:长任务"));
    assert.equal(h.sent.filter((text) => text === "任务仍在处理中，完成后会自动回复。").length, 1);
    delete process.env.FAKE_PI_PROMPT_DELAY_MS;
  });

  it("warns shortly before the prompt timeout and reports a distinct timeout result", async () => {
    process.env.FAKE_PI_PROMPT_DELAY_MS = "700";
    const h = await createHarness({ promptTimeoutMs: 500, promptTimeoutWarningMs: 200, promptProgressAfterMs: 100 });
    h.enqueueText("超时任务");
    await waitFor(() => h.sent.some((text) => text.includes("任务即将达到")));
    await waitFor(() => h.sent.includes("任务已达到 1 分钟上限并已停止，请重新发送。"));
    assert.equal(h.echoes().length, 0);
    delete process.env.FAKE_PI_PROMPT_DELAY_MS;
  });

  it("handles /stop urgently while a Pi prompt is still running", async () => {
    process.env.FAKE_PI_PROMPT_DELAY_MS = "1_000";
    const h = await createHarness({ promptTimeoutMs: 5_000, promptProgressAfterMs: 2_000 });
    h.enqueueText("长任务");
    await delay(150);
    h.enqueueText("/stop");
    await waitFor(() => h.sent.includes("已停止当前生成。"));
    await delay(200);
    assert.equal(h.echoes().length, 0);
    assert.equal(h.sent.includes("这条消息暂时处理失败，请稍后重试。"), false);
    delete process.env.FAKE_PI_PROMPT_DELAY_MS;
  });

  it("acknowledges a message queued behind an active Pi prompt", async () => {
    process.env.FAKE_PI_PROMPT_DELAY_MS = "400";
    const h = await createHarness({ mergeTextWaitMs: 20, promptProgressAfterMs: 2_000 });
    h.enqueueText("先处理这个");
    await delay(180);
    h.enqueueText("之后处理这个");
    await waitFor(() => h.sent.includes("已收到你的新消息，当前任务完成后会继续处理。"));
    await waitFor(() => h.sent.includes("echo:先处理这个") && h.sent.includes("echo:之后处理这个"));
    assert.equal(h.sent.filter((text) => text === "已收到你的新消息，当前任务完成后会继续处理。").length, 1);
    delete process.env.FAKE_PI_PROMPT_DELAY_MS;
  });
});
