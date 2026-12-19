import assert from "node:assert/strict";
import { createServer, type RequestListener, type Server } from "node:http";
import { afterEach, describe, it } from "node:test";
import {
  CHANNEL_VERSION,
  getUpdates,
  ILINK_APP_CLIENT_VERSION,
  parseLosslessJson,
  requestJson,
  sendMessage,
} from "../src/ilink/client.js";

const servers: Server[] = [];

async function mockServer(handler: RequestListener): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock server did not bind");
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

describe("iLink client", () => {
  it("preserves uint64 message ids", () => {
    const parsed = parseLosslessJson<{ message_id: string }>('{"message_id":18446744073709551615}');
    assert.equal(parsed.message_id, "18446744073709551615");
  });

  it("sends official headers and a compatible channel version", async () => {
    let captured: { headers?: Record<string, string>; body?: any } = {};
    const { baseUrl } = await mockServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        captured = { headers: request.headers as Record<string, string>, body: JSON.parse(body) };
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ ret: 0, message_id: "42" }));
      });
    });
    const result = await sendMessage({ baseUrl, token: "test-token", to: "owner@im.wechat", text: "hello", contextToken: "ctx", clientId: "client-1" });
    assert.equal(result.message_id, "42");
    assert.equal(captured.headers?.authorization, "Bearer test-token");
    assert.equal(captured.headers?.authorizationtype, "ilink_bot_token");
    assert.equal(captured.headers?.["ilink-app-id"], "bot");
    assert.equal(captured.headers?.["ilink-app-clientversion"], ILINK_APP_CLIENT_VERSION);
    assert.ok(captured.headers?.["x-wechat-uin"]);
    assert.equal(captured.body.base_info.channel_version, CHANNEL_VERSION);
    assert.match(CHANNEL_VERSION, /^2\.4\.10\//);
    assert.equal(captured.body.msg.context_token, "ctx");
    assert.deepEqual(captured.body.msg.item_list, [{ type: 1, text_item: { text: "hello" } }]);
  });

  it("falls back to plain text when Markdown is rejected", async () => {
    const texts: string[] = [];
    const { baseUrl } = await mockServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        const parsed = JSON.parse(body);
        texts.push(parsed.msg.item_list[0].text_item.text);
        response.writeHead(200, { "Content-Type": "application/json" });
        if (texts.length === 1) response.end(JSON.stringify({ ret: -2, errcode: 400, errmsg: "invalid msg format" }));
        else response.end(JSON.stringify({ ret: 0, message_id: "43" }));
      });
    });
    await sendMessage({ baseUrl, token: "token", to: "owner@im.wechat", text: "**bold**\n`code`", clientId: "client-md" });
    assert.deepEqual(texts, ["**bold**\n`code`", "bold\ncode"]);
  });

  it("treats a long-poll timeout as an empty response", async () => {
    const { baseUrl } = await mockServer((_request, response) => {
      setTimeout(() => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ ret: 0, msgs: [], get_updates_buf: "next" }));
      }, 200);
    });
    const result = await getUpdates({ baseUrl, token: "token", cursor: "cursor", timeoutMs: 30 });
    assert.deepEqual(result, { ret: 0, msgs: [], get_updates_buf: "cursor" });
  });

  it("supports unauthenticated QR status requests", async () => {
    let authorization: string | undefined;
    const { baseUrl } = await mockServer((request, response) => {
      authorization = request.headers.authorization;
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ status: "wait" }));
    });
    const result = await requestJson<{ status: string }>({ baseUrl, endpoint: "ilink/bot/get_qrcode_status?qrcode=x", method: "GET", auth: "none" });
    assert.equal(result.status, "wait");
    assert.equal(authorization, undefined);
  });
});
