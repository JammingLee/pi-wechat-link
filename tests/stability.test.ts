import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_CONFIG } from "../src/config.js";
import { isAuthorizedPeer } from "../src/daemon/auth.js";
import { WechatDaemon } from "../src/daemon/daemon.js";
import type { WechatAccount } from "../src/types.js";

const account: WechatAccount = {
  accountId: "bot",
  token: "token",
  baseUrl: "https://example.invalid",
  userId: "owner",
  savedAt: new Date().toISOString(),
};

describe("stability guards", () => {
  it("fails closed when the scanned owner ID is missing", () => {
    assert.equal(isAuthorizedPeer(account, DEFAULT_CONFIG, "owner"), true);
    assert.equal(isAuthorizedPeer(account, DEFAULT_CONFIG, "stranger"), false);
    assert.equal(isAuthorizedPeer({ ...account, userId: "" }, DEFAULT_CONFIG, "stranger"), false);
    assert.equal(isAuthorizedPeer({ ...account, userId: "" }, { ...DEFAULT_CONFIG, dmPolicy: "allowlist", allowedUsers: ["friend"] }, "friend"), true);
  });

  it("prevents two daemons from sharing one home", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-wechat-singleton-"));
    const oldHome = process.env.PI_WECHAT_HOME;
    process.env.PI_WECHAT_HOME = dir;
    let first: WechatDaemon | undefined;
    try {
      first = new WechatDaemon();
      assert.throws(() => new WechatDaemon(), /already running/);
    } finally {
      await first?.stop();
      if (oldHome === undefined) delete process.env.PI_WECHAT_HOME;
      else process.env.PI_WECHAT_HOME = oldHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
