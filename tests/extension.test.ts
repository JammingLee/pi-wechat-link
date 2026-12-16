import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lookupSession } from "../src/extension.js";

describe("WeChat extension resume policy", () => {
  it("fails open when the daemon is unavailable", async () => {
    const result = await lookupSession("/tmp/missing.sock", "/tmp/session.jsonl", async () => {
      throw new Error("connect ENOENT");
    });
    assert.equal(result, null);
  });

  it("returns a managed session mapping when the daemon is available", async () => {
    const mapping = {
      accountId: "account",
      peerId: "owner",
      sessionPath: "/tmp/session.jsonl",
      title: "微信",
      updatedAt: 1,
    };
    const result = await lookupSession("/tmp/wechat.sock", "/tmp/session.jsonl", async () => mapping);
    assert.deepEqual(result, mapping);
  });
});
