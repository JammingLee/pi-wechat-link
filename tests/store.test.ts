import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { Store } from "../src/store/database.js";
import { refMessageKey, renderRefMessage } from "../src/daemon/ref.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempStore(): { store: Store; dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "pi-wechat-store-"));
  dirs.push(dir);
  const path = join(dir, "state.sqlite");
  return { store: new Store(path), dir, path };
}

describe("Store", () => {
  it("atomically accepts messages, advances the cursor, and deduplicates", () => {
    const { store } = tempStore();
    const message = { message_id: "1", from_user_id: "owner", context_token: "ctx", item_list: [{ type: 1, text_item: { text: "hello" } }] };
    assert.equal(store.acceptMessages("account", [message], "cursor-1").length, 1);
    assert.equal(store.getMeta("cursor:account"), "cursor-1");
    assert.equal(store.acceptMessages("account", [message], "cursor-2").length, 0);
    assert.equal(store.getMeta("cursor:account"), "cursor-2");
    assert.equal(store.nextPending()?.messageId, "1");
    store.close();
  });

  it("marks interrupted work instead of replaying it after restart", () => {
    const { store, path } = tempStore();
    const accepted = store.acceptMessages("account", [{ message_id: "2", from_user_id: "owner" }]);
    assert.ok(store.markProcessing(accepted[0]!.id));
    store.close();
    const reopened = new Store(path);
    assert.equal(reopened.nextPending(), undefined);
    assert.equal(reopened.status().interrupted, 1);
    reopened.close();
  });

  it("persists quoted messages and resolves them by ID", () => {
    const { store } = tempStore();
    const ref = { message_id: "quoted-1", message_item: { type: 1, text_item: { text: "原消息" } } };
    assert.equal(refMessageKey(ref), "quoted-1");
    assert.equal(renderRefMessage(ref), "原消息");
    store.cacheRefMessage("account", "owner", "quoted-1", ref);
    assert.equal(renderRefMessage(store.getRefMessage("account", "owner", "quoted-1")!), "原消息");
    store.close();
  });

  it("reclaims a live-PID lease after its heartbeat expires", () => {
    const { store, path } = tempStore();
    assert.equal(store.tryAcquireLease("session:account:owner", "worker:old", process.pid), true);
    const db = new DatabaseSync(path);
    db.prepare("UPDATE leases SET updated_at = ? WHERE resource = ?").run(Date.now() - 120_000, "session:account:owner");
    db.close();
    assert.equal(store.tryAcquireLease("session:account:owner", "worker:new", process.pid), true);
    assert.equal(store.getLease("session:account:owner")?.owner, "worker:new");
    store.close();
  });

  it("persists context tokens, sessions, leases, and outbox retries", () => {
    const { store } = tempStore();
    store.setContextToken("account", "owner", "token");
    assert.equal(store.getContextToken("account", "owner"), "token");
    store.upsertSession("account", "owner", "/tmp/session.jsonl", "微信");
    assert.equal(store.findSessionByPath("/tmp/session.jsonl")?.peerId, "owner");
    assert.equal(store.tryAcquireLease("session:account:owner", "worker:1", 99999999), true);
    assert.equal(store.tryAcquireLease("session:account:owner", "tui:2", process.pid), true);
    store.releaseLease("session:account:owner", "tui:2");
    store.enqueueOutbox("account", "owner", "client-1", "hello");
    const outbox = store.nextOutbox();
    assert.ok(outbox);
    store.markOutboxSending(outbox.id);
    store.rescheduleOutbox(outbox.id, 1, Date.now() + 10_000, "rate limit");
    assert.equal(store.nextOutbox(), undefined);
    store.close();
  });
});
