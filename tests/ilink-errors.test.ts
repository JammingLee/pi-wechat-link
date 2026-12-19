import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { explainILinkError, ILinkError } from "../src/ilink/client.js";

describe("iLink error classification", () => {
  it("explains stale sessions and rate limits", () => {
    assert.match(explainILinkError(new ILinkError("session timeout", { ret: -14 })), /重新扫码/);
    assert.match(explainILinkError(new ILinkError("prepare failed", { ret: -2 })), /尚未就绪|限流/);
  });

  it("explains network, timeout, HTTP and protocol failures", () => {
    assert.match(explainILinkError(new ILinkError("timed out", { kind: "timeout" })), /超时/);
    assert.match(explainILinkError(new ILinkError("failed", { kind: "network" })), /网络/);
    assert.match(explainILinkError(new ILinkError("HTTP 503", { kind: "http" })), /服务暂时不可用/);
    assert.match(explainILinkError(new ILinkError("HTTP 404", { kind: "http" })), /不存在|过期/);
    assert.match(explainILinkError(new ILinkError("empty", { kind: "protocol" })), /返回异常/);
  });
});
