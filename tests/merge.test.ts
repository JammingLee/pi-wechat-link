import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { InboundMergeQueue, type MergeBatch } from "../src/daemon/merge.js";

const timings = { imageWaitMs: 8_000, textWaitMs: 2_000, maxBatchMs: 20_000 };

function drain(queue: InboundMergeQueue<string>, now: number): MergeBatch<string>[] {
  queue.finalizeDue(now);
  const batches: MergeBatch<string>[] = [];
  while (true) {
    const batch = queue.nextReady();
    if (!batch) break;
    batches.push(batch);
  }
  return batches;
}

describe("InboundMergeQueue", () => {
  it("waits 8s after an image, then 2s after follow-up text", () => {
    const queue = new InboundMergeQueue<string>(timings);
    queue.push({ peerId: "owner", at: 1_000, kind: "image", item: "img" });
    assert.equal(queue.nextDeadline(), 9_000);
    assert.deepEqual(drain(queue, 8_999), []);

    queue.push({ peerId: "owner", at: 5_000, kind: "text", item: "question" });
    assert.equal(queue.nextDeadline(), 7_000);
    assert.deepEqual(drain(queue, 6_999), []);

    queue.push({ peerId: "owner", at: 6_000, kind: "text", item: "more detail" });
    assert.equal(queue.nextDeadline(), 8_000);

    const batches = drain(queue, 8_000);
    assert.equal(batches.length, 1);
    assert.equal(batches[0]?.kind, "merge");
    assert.deepEqual(batches[0]?.items, ["img", "question", "more detail"]);
    assert.equal(batches[0]?.startedAt, 1_000);
  });

  it("waits 2s after text first, merges an image inside that window, then uses the image wait", () => {
    const queue = new InboundMergeQueue<string>(timings);
    queue.push({ peerId: "owner", at: 1_000, kind: "text", item: "look" });
    assert.equal(queue.nextDeadline(), 3_000);

    queue.push({ peerId: "owner", at: 2_000, kind: "image", item: "img" });
    assert.equal(queue.nextDeadline(), 10_000);
    assert.deepEqual(drain(queue, 9_999), []);

    const batches = drain(queue, 10_000);
    assert.equal(batches.length, 1);
    assert.deepEqual(batches[0]?.items, ["look", "img"]);
  });

  it("restarts the image wait for each image but caps the batch at 20s", () => {
    const queue = new InboundMergeQueue<string>(timings);
    queue.push({ peerId: "owner", at: 1_000, kind: "image", item: "img-1" });
    queue.push({ peerId: "owner", at: 7_000, kind: "image", item: "img-2" });
    assert.equal(queue.nextDeadline(), 15_000);
    queue.push({ peerId: "owner", at: 13_000, kind: "image", item: "img-3" });
    assert.equal(queue.nextDeadline(), 21_000);

    assert.deepEqual(drain(queue, 20_999), []);
    const ready = drain(queue, 21_000);
    assert.equal(ready.length, 1);
    assert.deepEqual(ready[0]?.items, ["img-1", "img-2", "img-3"]);
    assert.equal(ready[0]?.startedAt, 1_000);
  });

  it("treats messages after the window as a follow-up batch", () => {
    const queue = new InboundMergeQueue<string>(timings);
    queue.push({ peerId: "owner", at: 1_000, kind: "text", item: "first" });
    queue.push({ peerId: "owner", at: 5_000, kind: "text", item: "second" });
    const batches = drain(queue, 7_000);
    assert.equal(batches.length, 2);
    assert.deepEqual(batches[0]?.items, ["first"]);
    assert.deepEqual(batches[1]?.items, ["second"]);
  });

  it("keeps commands standalone and closes any earlier pending batch in order", () => {
    const queue = new InboundMergeQueue<string>(timings);
    queue.push({ peerId: "owner", at: 1_000, kind: "image", item: "img" });
    queue.push({ peerId: "owner", at: 2_000, kind: "command", item: "/resume" });
    queue.push({ peerId: "owner", at: 2_500, kind: "text", item: "after command" });
    const batches = drain(queue, 3_000);
    assert.equal(batches.length, 2);
    assert.equal(batches[0]?.kind, "merge");
    assert.deepEqual(batches[0]?.items, ["img"]);
    assert.equal(batches[1]?.kind, "command");
    assert.deepEqual(batches[1]?.items, ["/resume"]);
    assert.equal(queue.nextDeadline(), 4_500);
  });

  it("reports when a new batch opens so callers can announce image receipt once", () => {
    const queue = new InboundMergeQueue<string>(timings);
    assert.equal(queue.push({ peerId: "owner", at: 1_000, kind: "image", item: "img-1" }), true);
    assert.equal(queue.push({ peerId: "owner", at: 2_000, kind: "image", item: "img-2" }), false);
    assert.equal(queue.push({ peerId: "owner", at: 30_000, kind: "image", item: "img-3" }), true);
  });

  it("keeps different peers separate", () => {
    const queue = new InboundMergeQueue<string>(timings);
    queue.push({ peerId: "owner", at: 1_000, kind: "text", item: "a" });
    queue.push({ peerId: "friend", at: 1_500, kind: "text", item: "b" });
    assert.equal(queue.nextDeadline(), 3_000);
    const first = drain(queue, 3_000);
    assert.deepEqual(first.map((batch) => [batch.peerId, batch.items]), [["owner", ["a"]]]);
    assert.equal(queue.nextDeadline(), 3_500);
    const second = drain(queue, 3_500);
    assert.deepEqual(second.map((batch) => [batch.peerId, batch.items]), [["friend", ["b"]]]);
  });
});
